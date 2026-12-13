// SPDX-FileCopyrightText: 2026 Manuel Weißböck
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../ctx.js';
import { readStatus } from '../homeassistant/publisher.js';
import { requireAdmin } from '../session.js';

/** the connection state of the Home Assistant publisher (written by the background instance, readable on any replica) */
export function homeassistantRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get('/api/admin/homeassistant/status', { preHandler: requireAdmin(ctx) }, async () => readStatus(ctx));
}
