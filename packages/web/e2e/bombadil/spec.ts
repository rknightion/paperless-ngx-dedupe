import { always } from '@antithesishq/bombadil';
import { extract } from '@antithesishq/bombadil/browser';
import {
  defaultActions,
  noConsoleErrors,
  noHttpErrorCodes,
  noUncaughtExceptions,
  noUnhandledPromiseRejections,
} from '@antithesishq/bombadil/browser/defaults';

export {
  defaultActions,
  noConsoleErrors,
  noHttpErrorCodes,
  noUncaughtExceptions,
  noUnhandledPromiseRejections,
};

const navigationStatus = extract((state) => {
  const entry = state.window.performance.getEntriesByType('navigation')[0];
  if (!entry || !('responseStatus' in entry)) return null;
  const status = (entry as PerformanceNavigationTiming).responseStatus;
  return typeof status === 'number' ? status : null;
});

const resource5xxEntries = extract((state) => {
  const entries = state.window.performance.getEntriesByType('resource');
  const failed: Array<{ name: string; status: number }> = [];
  for (const entry of entries) {
    if ('responseStatus' in entry) {
      const status = (entry as PerformanceResourceTiming).responseStatus;
      if (typeof status === 'number' && status >= 500) {
        failed.push({ name: entry.name, status });
      }
    }
  }
  return failed;
});

const horizontalOverflowPx = extract((state) => {
  const docEl = state.document.documentElement;
  if (!docEl) return 0;
  return Math.max(0, docEl.scrollWidth - state.window.innerWidth);
});

const errorBoundaryStatus = extract((state) => {
  const alert = state.document.querySelector('[role="alert"]');
  if (!alert) return null;
  const statusWord = alert.querySelector('.status-word')?.textContent?.trim() ?? '';
  if (!statusWord.includes('FAIL')) return null;
  const heading = alert.querySelector('h1')?.textContent?.trim() ?? 'Error';
  return `${statusWord}: ${heading}`;
});

const mainContentLength = extract((state) => {
  const main = state.document.querySelector('main');
  return main?.textContent?.trim().length ?? 0;
});

export const no5xxResponses = always(
  () => (navigationStatus.current ?? 0) < 500 && resource5xxEntries.current.length === 0,
);

export const noHorizontalOverflow = always(() => horizontalOverflowPx.current <= 1);

export const noErrorBoundary = always(() => errorBoundaryStatus.current === null);

export const hasMainContent = always(() => mainContentLength.current > 0);
