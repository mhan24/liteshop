export function DeskHeading({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <header className="desk-heading">
      <h1>{title}</h1>
      {children}
    </header>
  );
}
