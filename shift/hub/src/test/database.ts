import "vitest";

export const adminUrl =
  process.env.SHIFT_TEST_DATABASE_URL ?? "postgres://postgres:shift@127.0.0.1:5544/shift";
export const databaseUrl = (name: string) =>
  Object.assign(new URL(adminUrl), { pathname: `/${name}` }).href;

declare module "vitest" {
  export interface ProvidedContext {
    template: string;
  }
}
