import { type AppConfig } from '../config.js';
import { type PaperlessReadiness } from '../queries/types.js';
import { PaperlessClient } from './client.js';
import {
  classifyPaperlessConnectionError,
  describePaperlessConnectionFailure,
} from './diagnostics.js';
import { toPaperlessConfig } from './schemas.js';

export async function checkPaperlessReadiness(config: AppConfig): Promise<PaperlessReadiness> {
  try {
    const client = new PaperlessClient({
      ...toPaperlessConfig(config),
      timeout: 5_000,
      maxRetries: 0,
    });
    await client.getStatistics();
    return {
      status: 'connected',
      apiVersion: client.apiVersion,
      category: null,
      message: null,
    };
  } catch (error) {
    const category = classifyPaperlessConnectionError(error);
    const failure = describePaperlessConnectionFailure(category);
    return {
      status: 'unavailable',
      apiVersion: null,
      category,
      message: failure.message,
    };
  }
}
