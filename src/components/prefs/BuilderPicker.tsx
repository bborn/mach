import { isTauri } from "@/lib/ipc";
import { BUILDER_PROVIDERS, isBuilderProvider, type BuilderProvider } from "@/lib/prefs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export function canCustomize() {
  return isTauri() && navigator.platform.startsWith("Mac");
}

const choices = Object.entries(BUILDER_PROVIDERS).map(([value, label]) => ({ value, label }));

export function BuilderPicker({
  id,
  label,
  value,
  onChange,
}: {
  id?: string;
  label: string;
  value: BuilderProvider;
  onChange: (provider: BuilderProvider) => void;
}) {
  return (
    <Select
      items={choices}
      value={value}
      onValueChange={(next) => {
        if (isBuilderProvider(next)) onChange(next);
      }}
    >
      <SelectTrigger id={id} aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {choices.map((choice) => (
          <SelectItem key={choice.value} value={choice.value}>
            {choice.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
