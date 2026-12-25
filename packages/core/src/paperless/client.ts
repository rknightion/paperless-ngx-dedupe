import { z, type ZodType } from 'zod';
import { createLogger } from '../logger.js';
import type { Logger } from '../logger.js';
import { paperlessRequestsTotal } from '../telemetry/metrics.js';
import type {
  PaperlessConfig,
  PaperlessDocument,
  PaperlessFileMetadata,
  PaperlessTag,
  PaperlessCorrespondent,
  PaperlessDocumentType,
  PaperlessCustomField,
  PaperlessStatistics,
  PaperlessStatus,
  PaperlessStoragePath,
  PaperlessRemoteVersion,
  ConnectionTestResult,
  DocumentUpdate,
} from './types.js';
import {
  paperlessDocumentSchema,
  paperlessFileMetadataSchema,
  paperlessTagSchema,
  paperlessCorrespondentSchema,
  paperlessDocumentTypeSchema,
  paperlessCustomFieldSchema,
  paperlessStatisticsSchema,
  paperlessStatusSchema,
  paperlessStoragePathSchema,
  paperlessRemoteVersionSchema,
  paginatedResponseSchema,
} from './schemas.js';
import {
  PaperlessApiError,
  PaperlessAuthError,
  PaperlessConnectionError,
  PaperlessReadOnlyError,
} from './errors.js';
import {
  classifyPaperlessConnectionError,
  describePaperlessConnectionFailure,
  type PaperlessConnectionDiagnostic,
} from './diagnostics.js';

/** Paperless-NGX matching_algorithm=0 disables automatic assignment matching. */
const MATCHING_NONE = 0;

export class PaperlessClient {
  private readonly baseUrl: string;
  private readonly readOnly: boolean;
  private readonly headers: Record<string, string>;
  private readonly timeout: number;
  private readonly maxRetries: number;
  private readonly logger: Logger;
  private detectedApiVersion: string | null = null;
  private detectedPngxVersion: string | null = null;

  constructor(config: PaperlessConfig) {
    let end = config.url.length;
    while (end > 0 && config.url[end - 1] === '/') end--;
    this.baseUrl = config.url.slice(0, end);

    this.headers = {
      Accept: 'application/json',
    };
    if (config.token) {
      this.headers['Authorization'] = `Token ${config.token}`;
    } else if (config.username && config.password) {
      const encoded = Buffer.from(`${config.username}:${config.password}`).toString('base64');
      this.headers['Authorization'] = `Basic ${encoded}`;
    }

    this.readOnly = config.readOnly ?? false;
    this.timeout = config.timeout ?? 30000;
    this.maxRetries = config.maxRetries ?? 3;
    this.logger = createLogger('paperless-client');
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private buildUrl(path: string): string {
    return `${this.baseUrl}${path.startsWith('/') ? path : '/' + path}`;
  }

  private async fetchWithRetry(
    url: string,
    options: RequestInit = {},
    attempt: number = 0,
  ): Promise<Response> {
    const mergedHeaders = { ...this.headers, ...options.headers };

    let response: Response;
    try {
      response = await fetch(url, {
        ...options,
        headers: mergedHeaders,
        signal: AbortSignal.timeout(this.timeout),
      });
    } catch (error) {
      if (
        error instanceof TypeError ||
        (error instanceof DOMException &&
          (error.name === 'TimeoutError' || error.name === 'AbortError'))
      ) {
        if (attempt < this.maxRetries) {
          const backoff = Math.min(2 ** attempt * 1000 + Math.random() * 1000, 30000);
          this.logger.warn(
            { attempt: attempt + 1, maxRetries: this.maxRetries, backoffMs: Math.round(backoff) },
            'Network error, retrying request',
          );
          await this.sleep(backoff);
          return this.fetchWithRetry(url, options, attempt + 1);
        }
        throw new PaperlessConnectionError(
          `Failed to connect after ${this.maxRetries} retries: ${(error as Error).message}`,
          error as Error,
        );
      }
      throw new PaperlessConnectionError(
        `Connection error: ${(error as Error).message}`,
        error instanceof Error ? error : undefined,
      );
    }

    if (response.status === 401 || response.status === 403) {
      const body = await response.text();
      throw new PaperlessAuthError(
        `Authentication failed: ${response.status} ${response.statusText}`,
        response.status,
        body,
      );
    }

    if (response.status === 429) {
      if (attempt < this.maxRetries) {
        let retryAfterMs = 5000;
        const retryAfter = response.headers.get('Retry-After');
        if (retryAfter) {
          const seconds = Number(retryAfter);
          if (!isNaN(seconds)) {
            retryAfterMs = Math.min(seconds * 1000, 60000);
          } else {
            const date = new Date(retryAfter);
            if (!isNaN(date.getTime())) {
              retryAfterMs = Math.min(Math.max(date.getTime() - Date.now(), 0), 60000);
            }
          }
        }
        this.logger.warn(
          { attempt: attempt + 1, maxRetries: this.maxRetries, retryAfterMs },
          'Rate limited (429), retrying after delay',
        );
        await this.sleep(retryAfterMs);
        return this.fetchWithRetry(url, options, attempt + 1);
      }
      const body = await response.text();
      throw new PaperlessApiError(
        `Rate limited: ${response.status} ${response.statusText}`,
        response.status,
        body,
      );
    }

    if (response.status >= 500 && response.status < 600) {
      if (attempt < this.maxRetries) {
        const backoff = Math.min(2 ** attempt * 1000 + Math.random() * 1000, 30000);
        this.logger.warn(
          {
            attempt: attempt + 1,
            maxRetries: this.maxRetries,
            statusCode: response.status,
            backoffMs: Math.round(backoff),
          },
          'Server error, retrying request',
        );
        await this.sleep(backoff);
        return this.fetchWithRetry(url, options, attempt + 1);
      }
      const body = await response.text();
      throw new PaperlessApiError(
        `Server error: ${response.status} ${response.statusText}`,
        response.status,
        body,
      );
    }

    if (response.status >= 400 && response.status < 500) {
      const body = await response.text();
      throw new PaperlessApiError(
        `Client error: ${response.status} ${response.statusText}`,
        response.status,
        body,
      );
    }

    if (!this.detectedApiVersion) {
      const apiVer = response.headers.get('X-Api-Version');
      const pngxVer = response.headers.get('X-Version');
      if (apiVer) {
        this.detectedApiVersion = apiVer;
        this.detectedPngxVersion = pngxVer;
        // Pin subsequent requests to the server's reported API version so we
        // always get the latest format without requesting an unsupported version.
        this.headers['Accept'] = `application/json; version=${apiVer}`;
        this.logger.info(
          { apiVersion: apiVer, pngxVersion: pngxVer },
          'Detected Paperless-NGX API version',
        );
      }
    }

    paperlessRequestsTotal().add(1, {
      method: options.method ?? 'GET',
      status_code: response.status,
    });

    return response;
  }

  get apiVersion(): string | null {
    return this.detectedApiVersion;
  }

  get paperlessVersion(): string | null {
    return this.detectedPngxVersion;
  }

  async testConnection(): Promise<ConnectionTestResult> {
    try {
      const statsResponse = await this.fetchWithRetry(this.buildUrl('/api/statistics/'));
      const statsJson = await statsResponse.json();
      paperlessStatisticsSchema.parse(statsJson);

      const docsResponse = await this.fetchWithRetry(this.buildUrl('/api/documents/?page_size=1'));
      const docsJson = await docsResponse.json();
      const paginated = paginatedResponseSchema(paperlessDocumentSchema).parse(docsJson);

      return {
        success: true,
        version: this.detectedPngxVersion ?? this.detectedApiVersion ?? 'unknown',
        documentCount: paginated.count,
      };
    } catch (error) {
      if (error instanceof PaperlessAuthError) {
        return { success: false, error: 'Authentication failed' };
      }
      if (error instanceof PaperlessConnectionError) {
        return { success: false, error: `Connection failed: ${error.message}` };
      }
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async diagnoseConnection(): Promise<PaperlessConnectionDiagnostic> {
    try {
      const statsResponse = await this.fetchWithRetry(this.buildUrl('/api/statistics/'));
      const statsJson = await statsResponse.json();
      paperlessStatisticsSchema.parse(statsJson);

      const docsResponse = await this.fetchWithRetry(this.buildUrl('/api/documents/?page_size=1'));
      const docsJson = await docsResponse.json();
      const paginated = paginatedResponseSchema(paperlessDocumentSchema).parse(docsJson);

      return {
        connected: true,
        version: this.detectedPngxVersion ?? this.detectedApiVersion ?? 'unknown',
        documentCount: paginated.count,
      };
    } catch (error) {
      return describePaperlessConnectionFailure(classifyPaperlessConnectionError(error));
    }
  }

  /** List document IDs without transferring OCR text. */
  async *getDocumentIds(options?: {
    pageSize?: number;
  }): AsyncGenerator<{ ids: number[]; totalCount: number }> {
    const pageSize = options?.pageSize ?? 1000;
    const schema = paginatedResponseSchema(z.object({ id: z.number() }));
    let page = 1;
    let hasNext = true;
    while (hasNext) {
      const response = await this.fetchWithRetry(
        this.buildUrl(`/api/documents/?page=${page}&page_size=${pageSize}&ordering=id&fields=id`),
      );
      const parsed = schema.parse(await response.json());
      yield { ids: parsed.results.map((doc) => doc.id), totalCount: parsed.count };
      hasNext = parsed.next !== null;
      page++;
    }
  }

  async *getDocuments(options?: {
    ordering?: string;
    pageSize?: number;
  }): AsyncGenerator<{ results: PaperlessDocument[]; totalCount: number }> {
    const pageSize = options?.pageSize ?? 100;
    const ordering = options?.ordering ?? '-modified';
    const schema = paginatedResponseSchema(paperlessDocumentSchema);
    let page = 1;
    let hasNext = true;

    const fields = [
      'id',
      'title',
      'content',
      'tags',
      'correspondent',
      'document_type',
      'created',
      'modified',
      'added',
      'original_file_name',
      'archived_file_name',
      'archive_serial_number',
      'page_count',
      'mime_type',
      'custom_fields',
    ].join(',');

    while (hasNext) {
      this.logger.debug({ page, pageSize, ordering }, 'Fetching documents page');
      const response = await this.fetchWithRetry(
        this.buildUrl(
          `/api/documents/?page=${page}&page_size=${pageSize}&ordering=${ordering}&fields=${fields}`,
        ),
      );
      const json = await response.json();
      const parsed = schema.parse(json);

      yield { results: parsed.results, totalCount: parsed.count };

      hasNext = parsed.next !== null;
      page++;
    }
  }

  async getDocument(id: number): Promise<PaperlessDocument> {
    const response = await this.fetchWithRetry(this.buildUrl(`/api/documents/${id}/`));
    const json = await response.json();
    return paperlessDocumentSchema.parse(json);
  }

  async getDocumentMetadata(id: number, kind: 'files'): Promise<PaperlessFileMetadata>;
  async getDocumentMetadata(id: number): Promise<PaperlessDocument>;
  /** Keep the metadata-only document read by default; request file facts explicitly. */
  async getDocumentMetadata(
    id: number,
    kind?: 'files',
  ): Promise<PaperlessDocument | PaperlessFileMetadata> {
    if (kind === 'files') {
      const response = await this.fetchWithRetry(this.buildUrl(`/api/documents/${id}/metadata/`));
      return paperlessFileMetadataSchema.parse(await response.json());
    }
    const fields =
      'id,title,tags,correspondent,document_type,created,modified,added,original_file_name,archived_file_name,archive_serial_number,custom_fields';
    const response = await this.fetchWithRetry(
      this.buildUrl(`/api/documents/${id}/?fields=${fields}`),
    );
    const json = await response.json();
    return paperlessDocumentSchema.parse(json);
  }

  async getDocumentContent(id: number): Promise<string> {
    const doc = await this.getDocument(id);
    return doc.content;
  }

  async getTags(): Promise<PaperlessTag[]> {
    return this.fetchAllPaginated('/api/tags/', paperlessTagSchema);
  }

  async getCorrespondents(): Promise<PaperlessCorrespondent[]> {
    return this.fetchAllPaginated('/api/correspondents/', paperlessCorrespondentSchema);
  }

  async getDocumentTypes(): Promise<PaperlessDocumentType[]> {
    return this.fetchAllPaginated('/api/document_types/', paperlessDocumentTypeSchema);
  }

  async getCustomFields(): Promise<PaperlessCustomField[]> {
    return this.fetchAllPaginated('/api/custom_fields/', paperlessCustomFieldSchema);
  }

  async getStatistics(): Promise<PaperlessStatistics> {
    const response = await this.fetchWithRetry(this.buildUrl('/api/statistics/'));
    const json = await response.json();
    return paperlessStatisticsSchema.parse(json);
  }

  async getStatus(): Promise<PaperlessStatus> {
    const response = await this.fetchWithRetry(this.buildUrl('/api/status/'));
    const json = await response.json();
    return paperlessStatusSchema.parse(json);
  }

  async getStoragePaths(): Promise<PaperlessStoragePath[]> {
    return this.fetchAllPaginated('/api/storage_paths/', paperlessStoragePathSchema);
  }

  async getGroupCount(): Promise<number> {
    const response = await this.fetchWithRetry(this.buildUrl('/api/groups/?page_size=1'));
    const json = await response.json();
    return z.object({ count: z.number() }).parse(json).count;
  }

  async getUserCount(): Promise<number> {
    const response = await this.fetchWithRetry(this.buildUrl('/api/users/?page_size=1'));
    const json = await response.json();
    return z.object({ count: z.number() }).parse(json).count;
  }

  async getRemoteVersion(): Promise<PaperlessRemoteVersion> {
    const response = await this.fetchWithRetry(this.buildUrl('/api/remote_version/'));
    const json = await response.json();
    return paperlessRemoteVersionSchema.parse(json);
  }

  async updateDocument(id: number, update: DocumentUpdate): Promise<void> {
    if (this.readOnly) throw new PaperlessReadOnlyError();
    const body: Record<string, unknown> = {};
    if (update.title !== undefined) body.title = update.title;
    if (update.correspondent !== undefined) body.correspondent = update.correspondent;
    if (update.documentType !== undefined) body.document_type = update.documentType;
    if (update.tags !== undefined) body.tags = update.tags;
    if (update.created !== undefined) {
      const apiVer = this.detectedApiVersion ? Number.parseInt(this.detectedApiVersion, 10) : NaN;
      const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(update.created);
      if (!Number.isNaN(apiVer) && apiVer < 9 && isDateOnly) {
        // Paperless-NGX < 2.16 (API v1-v8) models Document.created as a DateTimeField
        // and accepts YYYY-MM-DD through created_date (midnight in the server timezone).
        body.created_date = update.created;
      } else {
        // Paperless-NGX 2.16+ and 3.x (API v9-v10) model Document.created as a DateField
        // accepting YYYY-MM-DD directly and deprecate created_date.
        body.created = update.created;
      }
    }
    if (update.customFields !== undefined) body.custom_fields = update.customFields;

    await this.fetchWithRetry(this.buildUrl(`/api/documents/${id}/`), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async createCorrespondent(name: string): Promise<PaperlessCorrespondent> {
    if (this.readOnly) throw new PaperlessReadOnlyError();
    const response = await this.fetchWithRetry(this.buildUrl('/api/correspondents/'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, matching_algorithm: MATCHING_NONE }),
    });
    const json = await response.json();
    return paperlessCorrespondentSchema.parse(json);
  }

  async createDocumentType(name: string): Promise<PaperlessDocumentType> {
    if (this.readOnly) throw new PaperlessReadOnlyError();
    const response = await this.fetchWithRetry(this.buildUrl('/api/document_types/'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, matching_algorithm: MATCHING_NONE }),
    });
    const json = await response.json();
    return paperlessDocumentTypeSchema.parse(json);
  }

  async createTag(name: string): Promise<PaperlessTag> {
    if (this.readOnly) throw new PaperlessReadOnlyError();
    const response = await this.fetchWithRetry(this.buildUrl('/api/tags/'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, matching_algorithm: MATCHING_NONE }),
    });
    const json = await response.json();
    return paperlessTagSchema.parse(json);
  }

  async deleteDocument(id: number): Promise<void> {
    if (this.readOnly) throw new PaperlessReadOnlyError();
    const response = await this.fetchWithRetry(this.buildUrl(`/api/documents/${id}/`), {
      method: 'DELETE',
    });
    if (response.status !== 204) {
      const body = await response.text();
      throw new PaperlessApiError(
        `Expected 204 for DELETE, got ${response.status}`,
        response.status,
        body,
      );
    }
  }

  /** Restore only the selected IDs; an empty selection never means the whole recycle bin. */
  async restoreFromTrash(documentIds: number[]): Promise<number[]> {
    if (this.readOnly) throw new PaperlessReadOnlyError();
    const ids = [...new Set(documentIds)];
    if (ids.length === 0) return [];
    const response = await this.fetchWithRetry(this.buildUrl('/api/trash/'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'restore', documents: ids }),
    });
    return z
      .object({ result: z.literal('OK'), doc_ids: z.array(z.number().int().positive()) })
      .parse(await response.json()).doc_ids;
  }

  /** Page recycle-bin IDs so callers can intersect them with a deletion run before restoring. */
  async *getTrashDocumentIds(): AsyncGenerator<number[]> {
    const schema = paginatedResponseSchema(z.object({ id: z.number().int().positive() }));
    let page = 1;
    let hasNext = true;
    while (hasNext) {
      const response = await this.fetchWithRetry(
        this.buildUrl(`/api/trash/?page=${page}&page_size=100&fields=id`),
      );
      const parsed = schema.parse(await response.json());
      yield parsed.results.map((doc) => doc.id);
      hasNext = parsed.next !== null;
      page++;
    }
  }

  async bulkEdit(
    documentIds: number[],
    method: string,
    parameters: Record<string, unknown>,
  ): Promise<void> {
    if (this.readOnly) throw new PaperlessReadOnlyError();
    await this.fetchWithRetry(this.buildUrl('/api/documents/bulk_edit/'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ documents: documentIds, method, parameters }),
    });
  }

  private async fetchAllPaginated<T>(path: string, schema: ZodType): Promise<T[]> {
    const paginatedSchema = paginatedResponseSchema(schema);
    const allResults: T[] = [];
    let page = 1;
    let hasNext = true;

    while (hasNext) {
      const separator = path.includes('?') ? '&' : '?';
      const url = this.buildUrl(`${path}${separator}page=${page}&page_size=100`);
      const response = await this.fetchWithRetry(url);
      const json = await response.json();
      const parsed = paginatedSchema.parse(json);

      allResults.push(...(parsed.results as T[]));

      hasNext = parsed.next !== null;
      page++;
    }

    return allResults;
  }
}
