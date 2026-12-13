import React from 'react';

export default function AppearanceControl({ appearance = 'system', onChange, compact = false }) {
  return (
    <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600">
      {!compact && <span>Theme:</span>}
      <select
        aria-label="Appearance"
        value={appearance}
        onChange={(event) => onChange?.(event.target.value)}
        className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 shadow-sm outline-none focus:border-blue-500"
      >
        <option value="system">System</option>
        <option value="light">Light</option>
        <option value="dark">Dark</option>
      </select>
    </label>
  );
}
