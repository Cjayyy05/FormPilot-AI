import type { VisualInput, VisualInvoice } from '../visual/invoice.ts';
import type { Event } from '../store.ts';

const lineFields = { item: 'Item code', description: 'Description', quantity: 'Quantity', price: 'Unit price', tax: 'Tax code' } as const;
const headerFields = { supplier: 'Supplier code', invoiceNumber: 'Invoice reference', invoiceDate: 'Invoice date', currency: 'Currency', total: 'Total payable' } as const;
const blankLine = { item: '', description: '', quantity: '', price: '', tax: '' };
export const blankVisual: VisualInput = { supplier: '', invoiceNumber: '', invoiceDate: '', currency: 'MYR', total: '', lines: [blankLine] };

export function VisualFields({ input, change }: { input: VisualInput; change: (value: VisualInput) => void }) {
  return <>
    {Object.entries(headerFields).map(([name, label]) => {
      const field = name as keyof typeof headerFields;
      return <div className="field" key={field}>
        <label htmlFor={`visual-${field}`}>{label}</label>
        <input id={`visual-${field}`} type={field === 'invoiceDate' ? 'date' : 'text'} value={input[field]}
          inputMode={field === 'total' ? 'decimal' : undefined} onChange={event => change({ ...input, [field]: event.target.value })} />
      </div>;
    })}
    <div className="visual-grid-editor">
      <div className="field-label-row"><h3>Line items</h3><span className="muted-sm">{input.lines.length} of 8</span></div>
      {input.lines.map((line, index) => <fieldset className="visual-line-fields" key={index}>
        <legend>Line {index + 1}</legend>
        {Object.entries(lineFields).map(([name, label]) => {
          const field = name as keyof typeof lineFields;
          const id = `visual-${index}-${field}`;
          return <div className="field" key={field}>
            <label htmlFor={id}>{label}</label>
            <input id={id} value={line[field]} inputMode={field === 'price' ? 'decimal' : field === 'quantity' ? 'numeric' : undefined}
              onChange={event => change({ ...input, lines: input.lines.map((item, lineIndex) => lineIndex === index ? { ...item, [field]: event.target.value } : item) })} />
          </div>;
        })}
        {input.lines.length > 1 && <button type="button" className="text-btn" onClick={() => change({ ...input, lines: input.lines.filter((_, i) => i !== index) })}
          aria-label={`Remove line ${index + 1}`}>Remove</button>}
      </fieldset>)}
      <button type="button" className="btn btn-secondary btn-sm" disabled={input.lines.length >= 8}
        onClick={() => change({ ...input, lines: [...input.lines, blankLine] })}>Add line</button>
    </div>
  </>;
}

export function VerifiedVisualLines({ invoice }: { invoice: VisualInvoice }) {
  const currency = (minor: number) => new Intl.NumberFormat('en-MY', { style: 'currency', currency: invoice.currency }).format(minor / 100);
  return <div className="visual-grid-editor">
    <p className="muted-sm">Supplier code {invoice.supplierId} · {invoice.company}</p>
    <div className="table-wrap">
      <table className="data-table">
        <thead><tr><th scope="col">Item</th><th scope="col">Description</th><th scope="col">Qty</th><th scope="col">Unit price</th><th scope="col">Tax</th></tr></thead>
        <tbody>{invoice.lines.map((line, index) => <tr key={index}><td>{line.item}</td><td>{line.description}</td>
          <td className="tabular">{line.quantity}</td><td className="tabular">{currency(line.priceMinor)}</td>
          <td>{line.tax} · {currency(line.taxMinor)}</td></tr>)}</tbody>
      </table>
    </div>
    <p className="muted-sm">Subtotal {currency(invoice.subtotalMinor)} · Tax {currency(invoice.taxMinor)}</p>
  </div>;
}

type ProposalEvidence = { evidenceFrame?: string; status?: string; role?: string; row?: number; evidence?: string; box?: number[] };
export function VisualEvidence({ runUrl, events }: { runUrl: string; events: Event[] }) {
  const proposals = events.filter(event => event.kind === 'visual-proposal').map(event => event.detail as ProposalEvidence);
  const drafted = events.filter(event => event.kind === 'visual-draft-verified').at(-1)?.detail as { evidence?: string } | undefined;
  if (!proposals.length && !drafted?.evidence) return null;
  return <section className="surface">
    <div className="surface-header"><h2>Visual evidence</h2></div>
    <div className="surface-body stack-form">
      {proposals.map((proposal, index) => {
        const [top = 0, left = 0, bottom = 0, right = 0] = proposal.box ?? [];
        const evidenceUrl = proposal.evidenceFrame ? `${runUrl}/evidence/${proposal.evidenceFrame}` : undefined;
        const executed = events.some(event => event.kind === 'visual-grounding-executed' &&
          (event.detail as { frame?: string } | undefined)?.frame === proposal.evidenceFrame);
        return <details className="visual-evidence-detail" key={proposal.evidenceFrame ?? index}>
          <summary>{proposal.role?.replaceAll('-', ' ')}{proposal.row ? ` · Line ${proposal.row}` : ''} · {executed ? 'Executed' : proposal.status === 'found' ? 'Proposed' : proposal.status}</summary>
          <p className="muted-sm">{proposal.evidence}</p>
          {evidenceUrl && <figure className="visual-screenshot">
            <img src={evidenceUrl} alt={`Canvas screenshot used to locate ${proposal.role ?? 'the control'}`} loading="lazy" />
            {proposal.box && <svg role="presentation" viewBox="0 0 1000 1000" preserveAspectRatio="none">
              <rect x={left} y={top} width={right - left} height={bottom - top} fill="none" stroke="currentColor" strokeWidth="4" />
            </svg>}
          </figure>}
        </details>;
      })}
      {drafted?.evidence && <a className="sys-link" href={`${runUrl}/evidence/${drafted.evidence}`} target="_blank" rel="noreferrer">Open verified canvas review</a>}
    </div>
  </section>;
}
