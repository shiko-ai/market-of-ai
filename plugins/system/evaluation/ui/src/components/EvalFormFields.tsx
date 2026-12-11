import { useId, type ComponentProps } from "react";
import { Field, Select } from "@vortex-of-ai/ai-weaver-ui/react";

export function TextField({ label, value, onChange, placeholder, required = false, maxLength, hint }: {
  label: string; value: string; onChange: (value: string) => void; placeholder?: string; required?: boolean; maxLength?: number; hint?: string;
}) {
  return <label className="sp-field"><span className="sp-field-label">{label}</span>
    <input className="sp-input" required={required} maxLength={maxLength} value={value} placeholder={placeholder} onChange={event => onChange(event.target.value)}/>
    {hint && <span className="sp-field-hint">{hint}</span>}
  </label>;
}

export function SelectField({ label, required, ...select }: Omit<ComponentProps<typeof Select>, "ariaLabel" | "id"> & {
  label: string; required?: boolean;
}) {
  const id = useId();
  return <Field label={label} htmlFor={id} required={required}>
    <Select {...select} id={id} ariaLabel={label}/>
  </Field>;
}
