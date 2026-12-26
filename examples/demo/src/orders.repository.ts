import { Injectable } from "@nestjs/common";
import { pool } from "./db.js";
import type { Product } from "./products.repository.js";

export interface Order {
  id: number;
  customer_id: number;
  total: string;
  status: string;
}

@Injectable()
export class OrdersRepository {
  async recent(limit: number): Promise<Order[]> {
    const r = await pool.query<Order>(
      "SELECT id, customer_id, total, status FROM orders ORDER BY id DESC LIMIT $1",
      [limit],
    );
    return r.rows;
  }

  /** Called once per order by the service: the N+1 pattern the dashboard groups. */
  async customerName(id: number): Promise<string> {
    const r = await pool.query<{ name: string }>(
      "SELECT name FROM customers WHERE id = $1",
      [id],
    );
    return r.rows[0]?.name ?? "unknown";
  }

  async byId(id: number): Promise<Order | undefined> {
    const r = await pool.query<Order>("SELECT * FROM orders WHERE id = $1", [
      id,
    ]);
    return r.rows[0];
  }

  /** The order and the stock change together, or not at all. */
  async insert(customerId: number, product: Product): Promise<number> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const r = await client.query<{ id: number }>(
        "INSERT INTO orders VALUES (nextval('order_id'), $1, $2, 'paid') RETURNING id",
        [customerId, product.price],
      );
      await client.query(
        "UPDATE products SET stock = stock - 1 WHERE id = $1",
        [product.id],
      );
      await client.query("COMMIT");
      return r.rows[0]?.id ?? 0;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** A deliberately slow report (pg_sleep), highlighted as a slow query. */
  async revenueReport(): Promise<{ status: string; revenue: string }[]> {
    const r = await pool.query<{ status: string; revenue: string }>(
      "SELECT status, sum(total) AS revenue, pg_sleep(0.15) FROM orders GROUP BY status",
    );
    return r.rows.map(({ status, revenue }) => ({ status, revenue }));
  }

  /** Fails: the table does not exist. Shows an error span and an error trace. */
  async archived(): Promise<unknown[]> {
    const r = await pool.query(
      "SELECT * FROM archived_orders WHERE status = 'old'",
    );
    return r.rows;
  }
}
