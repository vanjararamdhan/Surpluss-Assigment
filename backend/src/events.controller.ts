import {
  BadRequestException, Body, ConflictException, Controller, Get, HttpCode, NotFoundException,
  Param, Post, Query,
} from '@nestjs/common';
import { EventsRepository } from './events.repository';

function validate(body: any): { eventId: string; type: string } {
  const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
  if (!body || typeof body !== 'object') throw new BadRequestException('body must be a JSON object');
  if (!isStr(body.eventId)) throw new BadRequestException('eventId must be a non-empty string');
  if (!isStr(body.type)) throw new BadRequestException('type must be a non-empty string');
  if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
    throw new BadRequestException('data must be an object');
  }
  if (!isStr(body.data.orderId)) throw new BadRequestException('data.orderId must be a non-empty string');
  return { eventId: body.eventId, type: body.type };
}

@Controller()
export class EventsController {
  constructor(private readonly repo: EventsRepository) {}

  /** Persist first, then acknowledge. 202 for both new and duplicate deliveries. */
  @Post('webhooks')
  @HttpCode(202)
  async receive(@Body() body: any) {
    const { eventId, type } = validate(body);
    const created = await this.repo.ingest(eventId, type, body);
    return { accepted: true, eventId, duplicate: !created };
  }

  @Get('events')
  list(@Query('limit') limit?: string) {
    return this.repo.list(limit ? Number(limit) || 200 : 200);
  }

  @Get('events/:eventId')
  async get(@Param('eventId') eventId: string) {
    const event = await this.repo.get(eventId);
    if (!event) throw new NotFoundException('event not found');
    return event;
  }

  @Post('events/:eventId/retry')
  @HttpCode(202)
  async retry(@Param('eventId') eventId: string) {
    const res = await this.repo.manualRetry(eventId);
    if (res === 'not_found') throw new NotFoundException('event not found');
    if (res === 'not_failed') throw new ConflictException('only permanently failed events can be retried');
    return { retried: true, eventId };
  }

  @Get('stats')
  stats() {
    return this.repo.stats();
  }

  @Get('health')
  health() {
    return { ok: true };
  }
}
