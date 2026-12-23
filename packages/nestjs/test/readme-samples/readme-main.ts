import { NestFactory } from "@nestjs/core";
import { NestrixInstrument } from "../../src/index.js";
import { AppModule } from "./for-root.js";

const app = await NestFactory.create(AppModule, {
  instrument: NestrixInstrument,
});
await app.listen(process.env.PORT ?? 3000);
