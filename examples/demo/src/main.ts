import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { NestrixInstrument, NestrixLogger } from "@nestrix-js/nestjs";
import { AppModule } from "./app.module.js";
import { seed } from "./db.js";
import { startPayments } from "./payments.client.js";

await seed();
startPayments();
const app = await NestFactory.create(AppModule, {
  instrument: NestrixInstrument,
  logger: new NestrixLogger(),
});
const port = Number(process.env.PORT ?? 3000);
await app.listen(port, "127.0.0.1");

// Traffic, so the dashboard has something to show. Requests come from outside any trace,
// so each one is a new root trace of the app.
const base = `http://127.0.0.1:${port}`;
const any = (n: number) => 1 + Math.floor(Math.random() * n);
/** What the visitors do, and how often out of 100 times. */
const visits: [number, string, () => string][] = [
  [38, "GET", () => "/products"],
  [26, "GET", () => `/orders/${any(40)}`],
  [14, "POST", () => `/orders?customer=${any(5)}&product=${any(5)}`],
  [13, "GET", () => "/orders"],
  [3, "GET", () => "/orders/99999"],
  [3, "GET", () => "/reports/revenue"],
  [3, "GET", () => "/archive"],
];
const deck = visits.flatMap(([times, ...visit]) =>
  Array.from({ length: times }, () => visit),
);
const users = ["u-ada", "u-grace", "u-linus", "u-margaret", "u-ken"];

function visit(): void {
  const [method, path] = deck[any(deck.length) - 1];
  fetch(base + path(), {
    method,
    headers: { "x-demo-user": users[any(users.length) - 1] },
  })
    .then((r) => r.text())
    .catch(() => {});
  // Busier and quieter over each four minutes, as traffic is.
  const pace = 420 + 260 * Math.sin((Date.now() / 240_000) * 2 * Math.PI);
  setTimeout(visit, pace * (0.4 + Math.random() * 1.2)).unref();
}
visit();
