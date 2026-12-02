/** One section of the profile page: a title, a muted line, then its cards. */
export const ProfileSection = ({
  title,
  line,
  children,
}: {
  title: string;
  line: string;
  children: React.ReactNode;
}) => (
  <section className="flex flex-col gap-3">
    <div className="flex flex-col gap-1">
      <h2 className="text-sm font-medium">{title}</h2>
      <p className="text-muted-foreground text-sm">{line}</p>
    </div>
    {children}
  </section>
);
