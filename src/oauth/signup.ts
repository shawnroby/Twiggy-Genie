// Reads the "Create an account" form on the sign-in page.
import type { z } from "zod";
import { signUpInput } from "../accounts/accounts.ts";
import type { SignUpValues } from "./page.ts";

type Form = Record<string, unknown> | undefined;

const one = (form: Form, name: string): string => {
  const value = form?.[name];
  return typeof value === "string" ? value.trim() : "";
};

export function typedValues(form: Form): SignUpValues {
  return {
    email: one(form, "email"),
    diet: one(form, "diet"),
    // One ticked box arrives as a string, and several as a list.
    allergens: [form?.allergens ?? []].flat().filter((name) => typeof name === "string"),
    noAllergies: one(form, "no_allergies") !== "",
    city: one(form, "city"),
    address: one(form, "address"),
    budget: one(form, "budget"),
  };
}

const MESSAGES: Record<string, string> = {
  email: "Enter a valid email address.",
  password: "Choose a password of 8 to 200 characters.",
  diet: "Choose your diet.",
  allergens: "Choose your allergies from the list.",
  city: "Choose your city.",
  address: "Enter your delivery address, up to 300 characters.",
  budget: "Enter the budget as an amount in rupees, or leave it empty.",
};

export function checkSignUp(form: Form): { input: z.output<typeof signUpInput> } | { error: string } {
  const { noAllergies, budget, ...values } = typedValues(form);
  // An empty list has to be a choice. A person who missed the question must not be treated as allergy-free.
  if (values.allergens.length === 0 && !noAllergies) {
    return { error: 'Choose your allergies, or "None of these".' };
  }
  if (values.allergens.length > 0 && noAllergies) {
    return { error: 'You chose allergies and also "None of these". Keep only the right one.' };
  }
  const result = signUpInput.safeParse({
    ...values, budget: budget === "" ? null : Number(budget), password: form?.password,
  });
  if (result.success) return { input: result.data };
  return { error: MESSAGES[String(result.error.issues[0]?.path[0])] ?? "Check the form and try again." };
}
