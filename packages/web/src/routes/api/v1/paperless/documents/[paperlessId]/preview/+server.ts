import { createPaperlessMediaProxy } from '$lib/server/paperless-media-proxy';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = createPaperlessMediaProxy('preview', 30_000);
