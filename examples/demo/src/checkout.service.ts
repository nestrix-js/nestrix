import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { OrdersRepository } from "./orders.repository.js";
import { PaymentsClient } from "./payments.client.js";
import { ProductsRepository } from "./products.repository.js";

/** One request that touches everything: queries, an outgoing call and a transaction. */
@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);

  constructor(
    private readonly products: ProductsRepository,
    private readonly payments: PaymentsClient,
    private readonly orders: OrdersRepository,
  ) {}

  async place(customerId: number, productId: number) {
    const product = await this.products.byId(productId);
    if (!product) throw new NotFoundException(`product ${productId}`);
    await this.orders.customerName(customerId);
    const receipt = await this.payments.charge(product.price);
    const id = await this.orders.insert(customerId, product);
    this.logger.log(`Order ${id} paid: ${product.name}, ${product.price}`);
    if (Number(product.price) > 100)
      this.logger.warn(`Order ${id} is over 100: check it by hand`);
    return { id, receipt };
  }
}
