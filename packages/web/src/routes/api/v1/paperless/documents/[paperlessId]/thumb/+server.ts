import { createPaperlessMediaProxy } from '$lib/server/paperless-media-proxy';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = createPaperlessMediaProxy('thumb', 15_000);
