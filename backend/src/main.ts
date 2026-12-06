import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule, CONFIG } from './app.module';
import { AppConfig } from './config';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors(); // the Next.js page calls this API from the browser
  app.enableShutdownHooks();
  const cfg = app.get<AppConfig>(CONFIG);
  await app.listen(cfg.port, '0.0.0.0');
}
bootstrap();
