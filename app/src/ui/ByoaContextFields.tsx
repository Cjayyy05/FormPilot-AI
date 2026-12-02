import type { ByoaContextualForm } from '../contracts.ts';

export const emptyContextualForm: ByoaContextualForm = {
  parent: { role: 'link', before: { selector: '', text: '' }, target: { selector: '', text: '' }, after: { selector: '', text: '' } },
  dialog: { role: 'button', before: { selector: '', text: '' }, target: { selector: '', text: '' }, after: { selector: '', text: '' } },
  dialogSelector: '', submitSelector: '',
};

export function ByoaContextFields({ value, onChange }: { value: ByoaContextualForm; onChange: (value: ByoaContextualForm) => void }) {
  return <div className="view-stack">
    {(['parent', 'dialog'] as const).map(phase => {
      const step = value[phase];
      const label = phase === 'parent' ? 'Parent selection' : 'Dialog opening';
      return <fieldset className="view-stack" key={phase}>
        <legend>{label}</legend>
        <label className="field">{label} role<select value={step.role} onChange={e =>
          onChange({ ...value, [phase]: { ...step, role: e.target.value as typeof step.role } })}>
          <option value="link">Link</option><option value="button">Button</option><option value="treeitem">Tree item</option>
          {phase === 'parent' && <option value="anchor">Anchor without a destination</option>}
        </select></label>
        <div className="field-grid">
          {(['before', 'target', 'after'] as const).map(part => <div className="view-stack" key={part}>
            <label className="field">{label} {part} selector<input required maxLength={160} value={step[part].selector}
              onChange={e => onChange({ ...value, [phase]: { ...step, [part]: { ...step[part], selector:e.target.value } } })} /></label>
            <label className="field">{label} {part} text<input required maxLength={120} value={step[part].text}
              onChange={e => onChange({ ...value, [phase]: { ...step, [part]: { ...step[part], text:e.target.value } } })} /></label>
          </div>)}
        </div>
      </fieldset>;
    })}
    <div className="field-grid">
      <label className="field">Business dialog selector<input required maxLength={160} value={value.dialogSelector}
        onChange={e => onChange({ ...value, dialogSelector:e.target.value })} /></label>
      <label className="field">Held create control selector<input required maxLength={160} value={value.submitSelector}
        onChange={e => onChange({ ...value, submitSelector:e.target.value })} /></label>
    </div>
  </div>;
}
