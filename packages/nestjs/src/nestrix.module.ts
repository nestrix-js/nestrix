import {
  type DynamicModule,
  type FactoryProvider,
  Inject,
  Module,
  type ModuleMetadata,
  type NestModule,
  Optional,
} from "@nestjs/common";
import {
  APP_INTERCEPTOR,
  ApplicationConfig,
  ModulesContainer,
} from "@nestjs/core";
import { NestrixCore } from "./core.js";
import { diagnostics } from "./diagnostics.js";
import { NestrixInterceptor } from "./http/interceptor.js";
import { handlersWatched, noteModuleDefinition } from "./methods/registry.js";
import { NestrixMicroservices } from "./microservices/index.js";
import type { NestrixModuleOptions } from "./options.js";
import {
  isDisabledByEnv,
  type ResolvedOptions,
  resolveOptions,
} from "./resolve-options.js";
import { loadNestrixRuntime } from "./runtime-loader.js";
import { NESTRIX_OPTIONS, NESTRIX_RUNTIME } from "./tokens.js";

export interface NestrixModuleAsyncOptions
  extends Pick<ModuleMetadata, "imports"> {
  inject?: FactoryProvider["inject"];
  /** Receives what `inject` lists, in order. May be async. */
  useFactory: (
    ...args: never[]
  ) => NestrixModuleOptions | Promise<NestrixModuleOptions>;
}

/** No providers at all: `enabled: false` registers nothing. */
function disabledModule(): DynamicModule {
  noteModuleDefinition(false);
  return { module: NestrixModule };
}

/**
 * The SDK, exporters and dashboard, loaded with a dynamic `import()` (D-99) only when this app's
 * options turn Nestrix on. Nest awaits the factory's promise before constructing `NestrixCore`.
 */
const runtimeProvider: FactoryProvider = {
  provide: NESTRIX_RUNTIME,
  inject: [NESTRIX_OPTIONS],
  useFactory: (options: ResolvedOptions) =>
    options.enabled ? loadNestrixRuntime() : undefined,
};

@Module({})
export class NestrixModule implements NestModule {
  // Optional: a disabled module has no providers. Properties, so that the published types of the
  // module do not name them.
  @Optional() @Inject(NestrixCore) private readonly core?: NestrixCore;
  @Optional()
  @Inject(ModulesContainer)
  private readonly modules?: ModulesContainer;
  @Optional()
  @Inject(ApplicationConfig)
  private readonly config?: ApplicationConfig;

  /**
   * Registers no middleware: Nest calls this right before it builds the routes, the last moment to
   * take the interceptor away where the handlers' own wrappers do its work (D-142). A factory that
   * returns nothing would leave a hole in Nest's list, and other packages read that list.
   */
  configure(): void {
    try {
      if (this.core?.telemetry?.ownsProvider !== true) return;
      if (!handlersWatched(this.core, this.modules?.values() ?? [])) return;
      const interceptors = this.config?.getGlobalInterceptors() ?? [];
      const own = interceptors.findIndex(
        (i) => i instanceof NestrixInterceptor,
      );
      if (own !== -1) interceptors.splice(own, 1);
    } catch (error) {
      diagnostics.countFailure("http.interceptor-kept", error);
    }
  }

  static forRoot(options: NestrixModuleOptions = {}): DynamicModule {
    const env = process.env;
    // Resolved here so an invalid option fails at module creation.
    const resolved = resolveOptions(options, env);
    if (!resolved.enabled) return disabledModule();
    noteModuleDefinition(true);
    // Start loading now (code only: nothing is registered or started), so it is normally done by
    // the time Nest constructs providers; `runtimeProvider` awaits the same promise.
    void loadNestrixRuntime();
    return {
      module: NestrixModule,
      global: true,
      providers: [
        { provide: NESTRIX_OPTIONS, useValue: resolved },
        runtimeProvider,
        NestrixCore,
        NestrixMicroservices,
        { provide: APP_INTERCEPTOR, useClass: NestrixInterceptor },
      ],
      exports: [NESTRIX_OPTIONS, NestrixCore],
    };
  }

  static forRootAsync(options: NestrixModuleAsyncOptions): DynamicModule {
    // The environment kill switch is known now; `enabled: false` from the factory is not,
    // so that case yields `ResolvedOptions.enabled === false` and an inert `NestrixCore`
    // (and the runtime is never loaded). Instances are decorated as for an enabled module:
    // `nestrixInstrumentIf` is the way to switch method wrappers off from configuration (D-99).
    if (isDisabledByEnv(process.env)) return disabledModule();
    noteModuleDefinition(true);
    return {
      module: NestrixModule,
      global: true,
      imports: options.imports ?? [],
      providers: [
        {
          provide: NESTRIX_OPTIONS,
          inject: options.inject ?? [],
          // Nest awaits an async factory before constructing any provider that depends on it.
          useFactory: async (...args: unknown[]) =>
            resolveOptions(
              await options.useFactory(...(args as never[])),
              process.env,
            ),
        },
        runtimeProvider,
        NestrixCore,
        NestrixMicroservices,
        { provide: APP_INTERCEPTOR, useClass: NestrixInterceptor },
      ],
      exports: [NESTRIX_OPTIONS, NestrixCore],
    };
  }
}
