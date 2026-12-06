import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { CoreModule } from './app.module';
import { Worker } from './worker';

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(CoreModule);
  const worker = app.get(Worker);
  worker.start();

  // Graceful stop: finish in-flight events. A hard kill (docker kill) is handled by the lease.
  const shutdown = async () => {
    await worker.stop();
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
bootstrap();
