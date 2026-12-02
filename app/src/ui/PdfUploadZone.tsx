import { useRef, useState } from 'react';
import type { ChangeEvent, DragEvent, FormEvent } from 'react';
import { Icon } from './icons.tsx';

const MAX_BYTES = 5 * 1024 * 1024;

type Props = {
  file?: File;
  onFileChange: (file: File | undefined) => void;
  onSubmit: (event: FormEvent) => void;
  busy: boolean;
  working: boolean;
  variant: 'inline' | 'panel';
  inputId?: string;
  srLabel?: string;
  title?: string;
  draggingTitle?: string;
  hint?: string;
  readyHint?: string;
  submitLabel?: string;
  workingLabel?: string;
};

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function PdfUploadZone({
  file,
  onFileChange,
  onSubmit,
  busy,
  working,
  variant,
  inputId = 'pdf',
  srLabel = 'Invoice PDF',
  title = 'Drop a supplier invoice PDF here or browse files',
  draggingTitle = 'Drop invoice PDF here',
  hint = 'PDF · 1–3 pages · up to 5 MB · synthetic test invoice',
  readyHint = 'Ready for live PDF extraction',
  submitLabel = 'Extract invoice',
  workingLabel = 'Extracting…',
}: Props) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [localError, setLocalError] = useState('');

  const validateAndSelect = (picked: File | undefined) => {
    setLocalError('');
    if (!picked) {
      onFileChange(undefined);
      return;
    }
    const isPdf = picked.type === 'application/pdf' || picked.name.toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      setLocalError('Select a PDF document (.pdf).');
      onFileChange(undefined);
      return;
    }
    if (picked.size === 0) {
      setLocalError('The selected PDF file is empty.');
      onFileChange(undefined);
      return;
    }
    if (picked.size > MAX_BYTES) {
      setLocalError('PDF exceeds the 5 MB size limit.');
      onFileChange(undefined);
      return;
    }
    onFileChange(picked);
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    validateAndSelect(event.target.files?.[0]);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!dragging) setDragging(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragging(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    validateAndSelect(event.dataTransfer.files?.[0]);
  };

  const openPicker = () => {
    if (inputRef.current) inputRef.current.value = '';
    inputRef.current?.click();
  };

  const clearFile = () => {
    setLocalError('');
    if (inputRef.current) inputRef.current.value = '';
    onFileChange(undefined);
  };

  return (
    <form className={`upload-zone-form variant-${variant}`} onSubmit={onSubmit}>
      <label htmlFor={inputId} className="sr-only">{srLabel}</label>
      <input
        ref={inputRef}
        id={inputId}
        name="pdf"
        type="file"
        accept="application/pdf,.pdf"
        className="sr-only-input"
        onChange={handleInputChange}
      />

      <div
        className={`dropzone ${dragging ? 'is-dragging' : ''} ${file ? 'has-file' : ''} ${localError ? 'has-error' : ''}`}
        onDragEnter={handleDragOver}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div className="dropzone-main">
          <div className="dropzone-icon-wrap" aria-hidden="true">
            <Icon name={file ? 'file' : 'upload'} size={18} />
          </div>

          {file ? (
            <div className="dropzone-copy">
              <div className="dropzone-file-row">
                <span className="dropzone-filename">{file.name}</span>
                <span className="dropzone-filesize tabular">{formatFileSize(file.size)}</span>
              </div>
              <span className="dropzone-hint">{readyHint}</span>
            </div>
          ) : (
            <div className="dropzone-copy">
              <span className="dropzone-title">
                {dragging ? draggingTitle : title}
              </span>
              <span className="dropzone-hint">{hint}</span>
            </div>
          )}
        </div>

        <div className="dropzone-actions">
          {file ? (
            <>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={openPicker}
                disabled={working}
              >
                Replace
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={clearFile}
                disabled={working}
                aria-label="Remove selected file"
              >
                Remove
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={openPicker}
              disabled={working}
            >
              Browse files
            </button>
          )}

          <button
            type="submit"
            className="btn btn-primary"
            disabled={!file || busy || working}
            aria-busy={working}
          >
            {working ? workingLabel : submitLabel}
          </button>
        </div>
      </div>

      {localError && (
        <p className="field-error upload-error" role="alert">
          {localError}
        </p>
      )}
    </form>
  );
}
