import { Module, OnApplicationShutdown, Inject } from '@nestjs/common';
import { Pool } from 'pg';
import { AppConfig, loadConfig } from './config';
import { createPool, migrate, waitForDatabase } from './db';
import { EventsController } from './events.controller';
import { EventsRepository } from './events.repository';
import { Worker } from './worker';

export const CONFIG = 'CONFIG';
export const POOL = 'POOL';

/** Shared by the API process and the worker processes. */
@Module({
  providers: [
    { provide: CONFIG, useFactory: () => loadConfig() },
    {
      provide: POOL,
      inject: [CONFIG],
      useFactory: async (cfg: AppConfig) => {
        const pool = createPool(cfg.databaseUrl);
        await waitForDatabase(pool);
        await migrate(pool);
        return pool;
      },
    },
    { provide: EventsRepository, inject: [POOL], useFactory: (pool: Pool) => new EventsRepository(pool) },
    { provide: Worker, inject: [EventsRepository, CONFIG], useFactory: (r: EventsRepository, c: AppConfig) => new Worker(r, c) },
  ],
  exports: [CONFIG, POOL, EventsRepository, Worker],
})
export class CoreModule implements OnApplicationShutdown {
  constructor(@Inject(POOL) private readonly pool: Pool) {}
  async onApplicationShutdown() {
    await this.pool.end().catch(() => undefined);
  }
}

@Module({ imports: [CoreModule], controllers: [EventsController] })
export class AppModule {}
