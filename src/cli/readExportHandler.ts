import type { ResolvedConfig } from '../config/loader.js';
import { exportRedactedVault, type ExportOptions, type ExportReport } from '../export/exporter.js';
import { type DiskHtmlExportOptions, type DiskHtmlExportReport, exportCleanHtmlVault } from '../export/htmlExporter.js';
import { AgentReadView } from '../secrets/agentReadView.js';

export function handleExportRedacted(config: ResolvedConfig, options: ExportOptions): ExportReport {
  const view = AgentReadView.open(config);
  try {
    return exportRedactedVault(view, options);
  } finally {
    view.close();
  }
}

export function handleExportCleanHtml(
  config: ResolvedConfig,
  options: Omit<DiskHtmlExportOptions, 'mode'>,
): DiskHtmlExportReport {
  const view = AgentReadView.open(config);
  try {
    return exportCleanHtmlVault(view, options);
  } finally {
    view.close();
  }
}
