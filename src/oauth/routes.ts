// Lets MCP apps connect with the user's normal Twiggy login (OAuth 2.1, as the MCP specification asks).
import express, { Router, type ErrorRequestHandler, type Request, type Response } from "express";
import { z } from "zod";
import { checkLogin, createUser, logInInput } from "../accounts/accounts.ts";
import type { User } from "../accounts/profile.ts";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { AppError, toVisibleError } from "../errors.ts";
import { limitPerMinute } from "../rate-limit.ts";
import { allowsRedirect, findClient, registerClient } from "./clients.ts";
import { OAuthError } from "./errors.ts";
import { createCode, disconnect, exchangeCode, refreshTokens } from "./grants.ts";
import { PAGE_HEADERS, problemPage, signInPage, signUpPage } from "./page.ts";
import { checkSignUp, typedValues } from "./signup.ts";

const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";
const mcpUrl = (config: Config) => `${config.publicUrl}/mcp`;

/** On a 401 from /mcp, tells the app where to start the sign-in. */
export function pointToSignIn(config: Config): ErrorRequestHandler {
  return (error, req, res, next) => {
    if (error instanceof AppError && error.status === 401) {
      const reason = req.get("authorization") ? 'error="invalid_token", ' : "";
      res.set("WWW-Authenticate", `Bearer ${reason}resource_metadata="${config.publicUrl}${RESOURCE_METADATA}/mcp"`);
    }
    next(error);
  };
}

function read<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;
  const [issue] = result.error.issues;
  throw new OAuthError("invalid_request", `${issue?.path.join(".")}: ${issue?.message}`);
}

const text = z.string().min(1).max(2000);

const authorizeInput = z.object({
  client_id: text,
  redirect_uri: text,
  response_type: z.literal("code"),
  code_challenge: z.string().regex(/^[\w-]{43}$/),
  code_challenge_method: z.literal("S256"),
  state: z.string().max(2000).optional(),
  resource: text.optional(),
});

const tokenInput = z.object({ grant_type: text, client_id: text, resource: text.optional() });
const codeInput = z.object({ code: text, redirect_uri: text, code_verifier: z.string().min(43).max(128) });
const refreshInput = z.object({ refresh_token: text });

export function oauthRoutes(db: Db, config: Config): Router {
  const router = Router();
  const form = express.urlencoded({ extended: false, limit: "20kb" });

  /** Older apps don't name the resource. There is only one, so that is safe. */
  function checkResource(resource: string | undefined): void {
    if (resource === undefined || URL.parse(resource)?.href === mcpUrl(config)) return;
    throw new OAuthError("invalid_target", `This server only gives access to ${mcpUrl(config)}.`);
  }

  // Discovery -----------------------------------------------------------------

  router.get([RESOURCE_METADATA, `${RESOURCE_METADATA}/mcp`], (_req, res) => {
    res.json({
      resource: mcpUrl(config),
      authorization_servers: [config.publicUrl],
      bearer_methods_supported: ["header"],
      resource_name: "Twiggy",
    });
  });

  router.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json({
      issuer: config.publicUrl,
      authorization_endpoint: `${config.publicUrl}/oauth/authorize`,
      token_endpoint: `${config.publicUrl}/oauth/token`,
      registration_endpoint: `${config.publicUrl}/oauth/register`,
      revocation_endpoint: `${config.publicUrl}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });

  // The page ------------------------------------------------------------------
  // The password is asked every time, so there is no cookie that another site could misuse.

  /** Until the user has decided, problems are shown here. Redirecting would let any app use Twiggy's address as a link. */
  async function checkRequest(input: unknown) {
    const fields = read(authorizeInput, input);
    const client = await findClient(db, fields.client_id);
    if (!allowsRedirect(client, fields.redirect_uri)) {
      throw new OAuthError("invalid_request", "The app asked to return to an address it has not registered.");
    }
    checkResource(fields.resource);
    return { fields, client, redirectUri: fields.redirect_uri };
  }

  function returnToApp(res: Response, fields: z.output<typeof authorizeInput>, result: Record<string, string>): void {
    const target = new URL(fields.redirect_uri);
    for (const [name, value] of Object.entries(result)) target.searchParams.set(name, value);
    if (fields.state !== undefined) target.searchParams.set("state", fields.state);
    target.searchParams.set("iss", config.publicUrl);
    res.redirect(303, target.href);
  }

  router.get("/oauth/authorize", limitPerMinute(60), async (req, res) => {
    res.set(PAGE_HEADERS).send(signInPage(await checkRequest(req.query)));
  });

  router.post("/oauth/authorize", limitPerMinute(20), form, async (req: Request, res) => {
    const request = await checkRequest(req.body);
    const { fields, client } = request;
    res.set(PAGE_HEADERS);
    const values = typedValues(req.body);

    async function allow(user: User) {
      const code = await createCode(db, {
        userId: user.id, clientId: client.id, redirectUri: fields.redirect_uri, codeChallenge: fields.code_challenge,
      });
      returnToApp(res, fields, { code });
    }

    switch (req.body.decision) {
      case "show_signin":
        return void res.send(signInPage({ ...request, email: values.email }));
      case "show_signup":
        return void res.send(signUpPage({ ...request, values }));
      case "allow": {
        const login = logInInput.safeParse(req.body);
        const user = login.success ? await checkLogin(db, login.data) : undefined;
        if (user) return allow(user);
        const error = "The email or password is wrong.";
        return void res.status(400).send(signInPage({ ...request, email: values.email, error }));
      }
      case "create": {
        const checked = checkSignUp(req.body);
        if ("error" in checked) return void res.status(400).send(signUpPage({ ...request, values, error: checked.error }));
        try {
          return await allow(await createUser(db, checked.input));
        } catch (error) {
          if (!(error instanceof AppError && error.code === "EMAIL_TAKEN")) throw error;
          const message = "An account with this email already exists. Sign in instead.";
          return void res.status(409).send(signInPage({ ...request, email: values.email, error: message }));
        }
      }
      default:
        returnToApp(res, fields, { error: "access_denied", error_description: "The user cancelled." });
    }
  });

  const showProblem: ErrorRequestHandler = (error, _req, res, _next) => {
    const { status, message } = error instanceof OAuthError ? error : toVisibleError(error);
    res.status(status).set(PAGE_HEADERS).send(problemPage(message));
  };
  router.use("/oauth/authorize", showProblem);

  // For apps ------------------------------------------------------------------

  router.post("/oauth/register", limitPerMinute(30), async (req, res) => {
    res.status(201).set("Cache-Control", "no-store").json(await registerClient(db, req.body));
  });

  // Hosted assistants refresh for many users from few addresses, so this limit is high.
  router.post("/oauth/token", limitPerMinute(600), form, async (req, res) => {
    const { grant_type, client_id: clientId, resource } = read(tokenInput, req.body);
    checkResource(resource);
    res.set("Cache-Control", "no-store");
    if (grant_type === "authorization_code") {
      const { code, redirect_uri: redirectUri, code_verifier: codeVerifier } = read(codeInput, req.body);
      res.json(await exchangeCode(db, { code, clientId, redirectUri, codeVerifier }));
    } else if (grant_type === "refresh_token") {
      res.json(await refreshTokens(db, { clientId, refreshToken: read(refreshInput, req.body).refresh_token }));
    } else {
      throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
    }
  });

  router.post("/oauth/revoke", limitPerMinute(600), form, async (req, res) => {
    await disconnect(db, read(z.object({ token: text }), req.body).token);
    res.status(200).end();
  });

  const sendProblem: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof OAuthError) {
      res.status(error.status).json({ error: error.code, error_description: error.message });
      return;
    }
    const { status, message } = toVisibleError(error);
    const code = status === 429 ? "temporarily_unavailable" : status < 500 ? "invalid_request" : "server_error";
    res.status(status).json({ error: code, error_description: message });
  };
  router.use("/oauth", sendProblem);

  return router;
}
