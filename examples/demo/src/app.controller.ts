import {
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
} from "@nestjs/common";
import { CheckoutService } from "./checkout.service.js";
import { OrdersService } from "./orders.service.js";
import { ProductsRepository } from "./products.repository.js";

@Controller()
export class AppController {
  constructor(
    private readonly orders: OrdersService,
    private readonly products: ProductsRepository,
    private readonly checkout: CheckoutService,
  ) {}

  @Get("health")
  health() {
    return { ok: true };
  }

  @Get("orders")
  list() {
    return this.orders.list();
  }

  @Get("orders/:id")
  one(@Param("id", ParseIntPipe) id: number) {
    return this.orders.one(id);
  }

  @Get("reports/revenue")
  report() {
    return this.orders.report();
  }

  @Get("archive")
  archive() {
    return this.orders.archived();
  }

  @Get("products")
  catalogue() {
    return this.products.all();
  }

  @Post("orders")
  place(
    @Query("customer", ParseIntPipe) customer: number,
    @Query("product", ParseIntPipe) product: number,
  ) {
    return this.checkout.place(customer, product);
  }
}
