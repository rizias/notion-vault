import { useTranslation } from 'react-i18next';
import { Toaster as Sonner, type ToasterProps } from 'sonner';

export function Toaster({ theme = 'system', toastOptions, ...props }: ToasterProps) {
  const { t } = useTranslation();
  return (
    <Sonner
      theme={theme}
      position="bottom-right"
      richColors
      closeButton
      containerAriaLabel={t('notificationsLabel')}
      toastOptions={{
        closeButtonAriaLabel: t('closeToast'),
        ...toastOptions,
        classNames: {
          toast: 'border border-[var(--border)] bg-[var(--bg)] text-[var(--fg)] shadow-lg',
          actionButton: 'bg-[var(--accent-bg)] text-[var(--accent-fg)]',
          ...toastOptions?.classNames,
        },
      }}
      {...props}
    />
  );
}
