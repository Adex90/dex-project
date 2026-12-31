/** Remounted on each navigation: the new content comes in, the header and sidebar (the layout's) stay. */
export default function Template({ children }: { children: React.ReactNode }) {
  return <div className="route-enter">{children}</div>;
}
