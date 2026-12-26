import { createServer } from "node:http";
import { Injectable } from "@nestjs/common";

const PORT = Number(process.env.PAYMENTS_PORT ?? 3399);

/** Stands in for a payment provider: a plain HTTP server that takes 20 to 70 ms to answer. */
export function startPayments(): void {
  createServer((_req, res) => {
    setTimeout(
      () => res.end(JSON.stringify({ receipt: `r-${Date.now()}` })),
      20 + Math.random() * 50,
    );
  })
    .listen(PORT, "127.0.0.1")
    .unref();
}

@Injectable()
export class PaymentsClient {
  async charge(amount: string): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${PORT}/charges`, {
      method: "POST",
      body: JSON.stringify({ amount }),
    });
    return ((await res.json()) as { receipt: string }).receipt;
  }
}
