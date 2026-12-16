/** Creator-authored or approved text, displayed as plain text. */
export function PlanSummary({ lines }: { lines: string[] }) {
  if (!lines.length) return null;
  return (
    <ul data-first-version-summary="" className="mt-3 list-disc space-y-1 break-words ps-5 text-sm leading-5 text-zinc-700 dark:text-zinc-300">
      {lines.map((line, index) => <li key={index}>{line}</li>)}
    </ul>
  );
}
