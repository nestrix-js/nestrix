// Global state: no host SDK, so Nestrix owns the provider. `methods.minDurationMs` under the tail
// decision (D-100, D-119): a failed request the ratio left out is exported without its short calls.
import "reflect-metadata";
import { Controller, Get, Inject, Injectable, Module } from "@nestjs/common";
import { afterAll, beforeAll, expect, it } from "vitest";
import { NestrixInstrument } from "../src/methods/instrument.js";
import { NestrixModule } from "../src/nestrix.module.js";
import { bootInstrumented, waitFor } from "./methods/helpers.js";
import { type Receiver, startReceiver } from "./otel-helpers.js";

let receiver: Receiver;
beforeAll(async () => {
  receiver = await startReceiver();
});
afterAll(async () => {
  await receiver.close();
});

@Injectable()
class PriceService {
  round(n: number): number {
    return Math.round(n);
  }
}

@Injectable()
class CartService {
  constructor(@Inject(PriceService) private readonly price: PriceService) {}
  total(): never {
    for (let i = 0; i < 100; i++) this.price.round(i);
    throw new Error("boom");
  }
}

@Controller("cart")
class CartController {
  constructor(@Inject(CartService) private readonly cart: CartService) {}
  @Get()
  get(): never {
    return this.cart.total();
  }
}

it("exports the failed request's own chain, connected, and none of its short calls", async () => {
  @Module({
    imports: [
      NestrixModule.forRoot({
        export: {
          otlp: { endpoint: receiver.url.replace(/\/v1\/traces$/, "") },
          queue: { scheduledDelayMillis: 20 },
        },
        ui: false,
        metrics: false,
        sampleRate: 0,
        methods: { minDurationMs: 200 },
      }),
    ],
    controllers: [CartController],
    providers: [CartService, PriceService],
  })
  class App {}
  const app = await bootInstrumented("express", App, NestrixInstrument);
  try {
    expect((await app.get("/cart")).status).toBe(500);
    await waitFor(() => receiver.spans.length >= 3);
  } finally {
    await app.close();
  }
  const byName = new Map(receiver.spans.map((s) => [s.name, s]));
  expect([...byName.keys()].sort()).toEqual([
    "CartController.get",
    "CartService.total",
    "GET /cart",
  ]);
  expect(receiver.spans).toHaveLength(3);
  expect(byName.get("CartService.total")?.parentSpanId).toBe(
    byName.get("CartController.get")?.spanId,
  );
  expect(byName.get("CartController.get")?.parentSpanId).toBe(
    byName.get("GET /cart")?.spanId,
  );
}, 30_000);
