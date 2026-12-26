import { Injectable } from "@nestjs/common";
import { pool } from "./db.js";

export interface Product {
  id: number;
  name: string;
  price: string;
}

@Injectable()
export class ProductsRepository {
  async all(): Promise<Product[]> {
    const r = await pool.query<Product>(
      "SELECT id, name, price FROM products WHERE stock > 0 ORDER BY name",
    );
    return r.rows;
  }

  async byId(id: number): Promise<Product | undefined> {
    const r = await pool.query<Product>(
      "SELECT id, name, price FROM products WHERE id = $1",
      [id],
    );
    return r.rows[0];
  }
}
