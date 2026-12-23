import { Module } from "@nestjs/common";
import { NestrixModule } from "../../src/index.js";

@Module({
  imports: [NestrixModule.forRoot({ serviceName: "my-api" })],
  // ...your own controllers and providers
})
export class AppModule {}
