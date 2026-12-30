import { unifiedMergeView } from '@codemirror/merge';
import CodeMirror, { EditorView } from '@uiw/react-codemirror';
import { useMemo } from 'react';
import { cn } from '@web/lib/utils.ts';

export interface MergeDiffPaneProps {
  original: string;
  modified: string;
  dark: boolean;
  className?: string;
}

export function MergeDiffPane({ original, modified, dark, className }: MergeDiffPaneProps) {
  const extensions = useMemo(
    () => [
      EditorView.lineWrapping,
      unifiedMergeView({
        original,
        highlightChanges: true,
        gutter: true,
        mergeControls: false,
      }),
    ],
    [original],
  );

  return (
    <div className={cn('overflow-hidden rounded-md border border-[var(--border)]', className)}>
      <CodeMirror
        value={modified}
        theme={dark ? 'dark' : 'light'}
        readOnly
        editable={false}
        basicSetup={false}
        indentWithTab={false}
        maxHeight="52vh"
        extensions={extensions}
        className="text-xs"
      />
    </div>
  );
}
