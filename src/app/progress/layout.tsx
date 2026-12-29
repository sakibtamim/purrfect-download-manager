export default function ProgressLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col bg-background text-foreground">
      {children}
    </div>
  );
}
