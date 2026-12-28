// D-142: with `NestrixInstrument` in an app whose provider Nestrix owns, no global interceptor. A
// request's span says the same without it, on all three adapters.
// Global state: no host SDK; Nestrix owns the provider (OTLP export to a local receiver), one app
// at a time.
import "reflect-metadata";
import {
  BadRequestException,
  type CallHandler,
  Catch,
  Controller,
  type ExceptionFilter,
  type ExecutionContext,
  ForbiddenException,
  Get,
  Inject,
  Injectable,
  Module,
  type NestInterceptor,
  NotFoundException,
  type OnApplicationBootstrap,
  Param,
  ParseIntPipe,
  type Provider,
  Scope,
  Sse,
  type Type,
  UseFilters,
  UseGuards,
} from "@nestjs/common";
import { APP_INTERCEPTOR, ApplicationConfig } from "@nestjs/core";
import { MessagePattern } from "@nestjs/microservices";
import { concat, type Observable, of, throwError } from "rxjs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NestrixInterceptor } from "../../src/http/interceptor.js";
import { NestrixInstrument } from "../../src/methods/instrument.js";
import { NestrixModule } from "../../src/nestrix.module.js";
import {
  type ReceivedSpan,
  type Receiver,
  startReceiver,
} from "../otel-helpers.js";
import { ADAPTERS, type AdapterName, bootInstrumented } from "./helpers.js";

class Unwelcome extends Error {}

@Catch(Unwelcome)
class UnwelcomeFilter implements ExceptionFilter {
  static caught = 0;
  catch(_error: Unwelcome, host: never): void {
    UnwelcomeFilter.caught++;
    const http = (host as { switchToHttp(): { getResponse(): never } })
      .switchToHttp()
      .getResponse() as {
      status?(code: number): { send(body: string): void };
      code?(code: number): { send(body: string): void };
      writeHead?(code: number): { end(body: string): void };
      raw?: unknown;
    };
    if (typeof http.status === "function") http.status(418).send("no");
    else http.writeHead?.(418).end("no");
  }
}

@Injectable()
class Forbids {
  canActivate(): boolean {
    throw new ForbiddenException("not yours");
  }
}

@Injectable()
class Hides {
  canActivate(): boolean {
    throw new NotFoundException("hidden");
  }
}

@Controller("things")
class ThingsController {
  @Get("ok/:id")
  ok(@Param("id") id: string): string {
    return id;
  }

  @Get("async/:id")
  async later(@Param("id") id: string): Promise<string> {
    await new Promise((r) => setTimeout(r, 1));
    return id;
  }

  @Get("missing/:id")
  missing(): never {
    throw new NotFoundException("no such thing");
  }

  @Get("broken")
  broken(): never {
    throw new TypeError("broken");
  }

  @Get("async-broken")
  async asyncBroken(): Promise<never> {
    await new Promise((r) => setTimeout(r, 1));
    throw new Error("async broken");
  }

  @Get("stream-broken")
  streamBroken(): Observable<string> {
    return throwError(() => new Error("stream broken"));
  }

  @Get("pipe/:n")
  pipe(@Param("n", ParseIntPipe) n: number): number {
    return n;
  }

  @Get("filtered")
  @UseFilters(UnwelcomeFilter)
  filtered(): never {
    throw new Unwelcome("filtered");
  }

  @Sse("events")
  events(): Observable<{ data: string }> {
    return concat(
      of({ data: "one" }),
      throwError(() => new BadRequestException("late")),
    );
  }

  @Get("forbidden")
  @UseGuards(Forbids)
  forbidden(): string {
    return "reached";
  }

  @Get("hidden")
  @UseGuards(Hides)
  hidden(): string {
    return "reached";
  }
}

abstract class Base {
  @Get("inherited")
  inherited(): never {
    throw new Error("from the base class");
  }
}

@Controller({ path: "scoped", scope: Scope.REQUEST })
class ScopedController extends Base {
  @Get("ok")
  ok(): string {
    return "ok";
  }

  @Get("broken")
  broken(): never {
    throw new Error("scoped");
  }
}

/** A message handler needs the interceptor, so an app that has one keeps it. */
@Controller()
class MessagesController {
  @MessagePattern("sum")
  sum(): number {
    return 1;
  }
}

/** As `@nestjs/idempotency` does: looks at the global interceptors when the app starts. */
@Injectable()
class ReadsInterceptors implements NestInterceptor, OnApplicationBootstrap {
  static seen: string[] = [];
  static runs = 0;

  constructor(
    @Inject(ApplicationConfig) private readonly config: ApplicationConfig,
  ) {}

  onApplicationBootstrap(): void {
    ReadsInterceptors.seen = this.config
      .getGlobalInterceptors()
      .map((i) => i.constructor.name);
  }

  intercept(_context: ExecutionContext, next: CallHandler) {
    ReadsInterceptors.runs += 1;
    return next.handle();
  }
}

const PATHS = [
  "/things/ok/1",
  "/things/async/1",
  "/things/missing/1",
  "/things/broken",
  "/things/async-broken",
  "/things/stream-broken",
  "/things/pipe/1",
  "/things/pipe/x",
  "/things/filtered",
  "/things/events",
  "/scoped/ok",
  "/scoped/broken",
  "/scoped/inherited",
  "/nowhere",
];

let receiver: Receiver;
beforeAll(async () => {
  receiver = await startReceiver();
});
afterAll(() => receiver.close());

interface Seen {
  name: string;
  status: unknown;
  attributes: Record<string, unknown>;
  events: { name: string; attributes: Record<string, unknown> }[];
}

/** The server spans of `paths`, in that order, and how often the interceptor ran. */
async function visit(
  adapter: AdapterName,
  paths: string[],
  controllers: Type[] = [],
  providers: Provider[] = [],
) {
  @Module({
    imports: [
      NestrixModule.forRoot({
        ui: false,
        metrics: false,
        logs: false,
        export: { otlp: { endpoint: new URL(receiver.url).origin } },
      } as never),
    ],
    controllers: [ThingsController, ScopedController, ...controllers],
    providers,
  })
  class Root {}
  const intercept = vi.spyOn(NestrixInterceptor.prototype, "intercept");
  receiver.spans.length = 0;
  const { get, close } = await bootInstrumented(
    adapter,
    Root,
    NestrixInstrument,
  );
  const answers: number[] = [];
  let intercepted = 0;
  try {
    for (const path of paths) answers.push((await get(path)).status);
  } finally {
    intercepted = intercept.mock.calls.length;
    await close();
    intercept.mockRestore();
  }
  const server = receiver.spans.filter((s) => s.kind === 2);
  const spans = paths.map((path) => {
    const own = server.filter((s) => s.attributes["url.path"] === path);
    expect(own, path).toHaveLength(1);
    return seen(own[0] as ReceivedSpan);
  });
  return { answers, intercepted, spans };
}

function seen({ name, status, attributes, events }: ReceivedSpan): Seen {
  return {
    name,
    status,
    attributes: Object.fromEntries(
      // The ports, dates and lengths of one run.
      Object.entries(attributes).filter(([key]) => !key.includes(".header.")),
    ),
    events: events.map((event) => ({
      name: event.name,
      attributes: Object.fromEntries(
        Object.entries(event.attributes).filter(
          ([key]) => key !== "exception.stacktrace",
        ),
      ),
    })),
  };
}

describe.each(ADAPTERS)("handlers without the interceptor on %s", (adapter) => {
  it("give the spans the interceptor gives", async () => {
    const before = UnwelcomeFilter.caught;
    const without = await visit(adapter, PATHS);
    expect(UnwelcomeFilter.caught).toBe(before + 1);
    const withIt = await visit(adapter, PATHS, [MessagesController]);
    expect(without.answers).toEqual(withIt.answers);
    expect(without.spans).toEqual(withIt.spans);
    expect(without.intercepted).toBe(1); // `@Sse()`
    expect(withIt.intercepted).toBe(PATHS.length); // `@Sse()` twice, `/nowhere` not

    const [ok, , missing, broken] = without.spans;
    expect(ok?.attributes["code.function.name"]).toBe("ThingsController.ok");
    expect(missing?.name).toBe("GET /things/missing/:id");
    expect(broken?.events[0]?.attributes["exception.type"]).toBe("TypeError");
    expect(without.spans.at(-1)?.name).toBe("GET");
  });

  it("leave the app's own global interceptors as they are", async () => {
    const own = [{ provide: APP_INTERCEPTOR, useClass: ReadsInterceptors }];
    const paths = ["/things/ok/1", "/scoped/ok"];
    ReadsInterceptors.runs = 0;
    const without = await visit(adapter, paths, [], own);
    expect(ReadsInterceptors.seen).toEqual(["ReadsInterceptors"]);
    expect(ReadsInterceptors.runs).toBe(paths.length);
    expect(without.intercepted).toBe(0);

    const withIt = await visit(adapter, paths, [MessagesController], own);
    expect(ReadsInterceptors.seen.toSorted()).toEqual([
      "NestrixInterceptor",
      "ReadsInterceptors",
    ]);
    expect(without.spans).toEqual(withIt.spans);
  });

  it("record what a guard throws, and keep the route of its 404", async () => {
    const paths = ["/things/forbidden", "/things/hidden"];
    const { answers, spans } = await visit(adapter, paths);
    expect(answers).toEqual([403, 404]);
    expect(spans.map((s) => s.name)).toEqual([
      "GET /things/forbidden",
      "GET /things/hidden",
    ]);
    expect(spans.map((s) => s.events[0]?.attributes)).toMatchObject([
      { "exception.message": "not yours" },
      { "exception.message": "hidden" },
    ]);
    expect(spans.map((s) => s.status)).toEqual([{}, {}]);
  });
});
