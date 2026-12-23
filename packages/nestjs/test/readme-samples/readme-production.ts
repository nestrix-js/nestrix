import { Module } from "@nestjs/common";
import { NestrixModule } from "../../src/index.js";

@Module({
  imports: [
    NestrixModule.forRoot({
      serviceName: "my-api",
      ui: {
        enabled: true,
        auth: { token: process.env.NESTRIX_UI_TOKEN ?? "" },
      },
    }),
  ],
  // ...your own controllers and providers
})
export class AppModule {}
