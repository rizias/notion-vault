import i18next from 'i18next';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '@web/components/ui/button.tsx';
import { Card } from '@web/components/ui/card.tsx';
import { reportClientError } from '@web/lib/errorReporter.ts';

interface ErrorBoundaryProps {
  children: ReactNode;
  resetKey?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, message: error.message || error.name || 'Unexpected error' };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    reportClientError({
      source: 'react-boundary',
      message: error.message || error.name || 'React render error',
      stack: error.stack,
      componentStack: info.componentStack ?? undefined,
    });
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: '' });
    }
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, message: '' });
  };

  private handleReload = (): void => {
    window.location.reload();
  };

  override render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="flex min-h-[240px] flex-1 items-center justify-center p-6">
        <Card className="flex w-full max-w-lg flex-col gap-3 p-5 text-sm">
          <strong className="text-base">{i18next.t('uiCrashTitle')}</strong>
          <code className="rounded bg-[var(--c-red-bg)] px-2.5 py-1.5 text-xs text-[var(--c-red-fg)] break-words">
            {this.state.message}
          </code>
          <p className="m-0 text-xs text-[var(--fg-muted)]">{i18next.t('uiCrashSavedHint')}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" size="md" onClick={this.handleReset}>
              {i18next.t('tryAgainBtn')}
            </Button>
            <Button variant="default" size="md" onClick={this.handleReload}>
              {i18next.t('reloadPageBtn')}
            </Button>
          </div>
        </Card>
      </div>
    );
  }
}
