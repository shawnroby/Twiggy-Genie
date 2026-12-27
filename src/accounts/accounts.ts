import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Queryable } from "../db/client.ts";
import { users } from "../db/schema.ts";
import { AppError } from "../errors.ts";
import { hashPassword, verifyPassword } from "./passwords.ts";
import { newProfile, newProfileInput, testProfileInput } from "./profile.ts";
import { issueToken, LOGIN_TOKEN_LIFETIME, TEST_TOKEN_LIFETIME } from "./tokens.ts";

const email = z.string().trim().toLowerCase().max(254).pipe(z.email());

export const signUpInput = newProfileInput.extend({ email, password: z.string().min(8).max(200) });
export const logInInput = z.object({ email, password: z.string().max(200) });

export async function createUser(db: Queryable, { email, password, ...profile }: z.output<typeof signUpInput>) {
  const values = { ...(await newProfile(db, profile)), email, passwordHash: await hashPassword(password) };
  // The unique index on email decides, so two sign-ups at the same moment cannot both succeed.
  const [user] = await db.insert(users).values(values).onConflictDoNothing().returning();
  if (!user) throw new AppError(409, "EMAIL_TAKEN", "An account with this email already exists. Log in instead.");
  return user;
}

export async function signUp(db: Db, input: z.output<typeof signUpInput>) {
  return db.transaction(async (tx) => {
    const user = await createUser(tx, input);
    return { user, ...(await issueToken(tx, user.id, LOGIN_TOKEN_LIFETIME)) };
  });
}

/** Returns nothing if the email or the password is wrong. */
export async function checkLogin(db: Db, { email, password }: z.output<typeof logInInput>) {
  const [user] = await db.select().from(users).where(eq(sql`lower(${users.email})`, email));
  const correct = await verifyPassword(password, user?.passwordHash);
  return correct ? user : undefined;
}

export async function logIn(db: Db, input: z.output<typeof logInInput>) {
  const user = await checkLogin(db, input);
  if (!user) throw new AppError(401, "WRONG_LOGIN", "The email or password is wrong.");
  return { user, ...(await issueToken(db, user.id, LOGIN_TOKEN_LIFETIME)) };
}

/** Every call makes a new user, so automated tests never share a cart or an order. */
export async function createTestUser(db: Db, input: z.output<typeof testProfileInput>): Promise<string> {
  const values = { ...(await newProfile(db, input)), isTest: true };
  return db.transaction(async (tx) => {
    const [user] = await tx.insert(users).values(values).returning({ id: users.id });
    return (await issueToken(tx, user!.id, TEST_TOKEN_LIFETIME)).token;
  });
}
