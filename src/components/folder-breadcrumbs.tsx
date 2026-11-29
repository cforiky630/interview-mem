import { ChevronRight, Home } from "lucide-react";

export type FolderBreadcrumbItem = {
  key: string;
  title: string;
  open?: () => void;
};

export function FolderBreadcrumbs({
  label,
  items,
}: {
  label: string;
  items: readonly FolderBreadcrumbItem[];
}) {
  if (items.length < 2) return null;
  return (
    <nav className="library-breadcrumb" aria-label={label}>
      {items.map((item, index) => (
        <span key={item.key} className="library-crumb-wrap">
          {index > 0 && (
            <ChevronRight
              size={13}
              className="library-crumb-sep"
              aria-hidden="true"
            />
          )}
          {index === items.length - 1 ? (
            <span className="library-crumb is-current" aria-current="page">
              {item.title}
            </span>
          ) : (
            <button type="button" className="library-crumb" onClick={item.open}>
              {index === 0 && <Home size={14} aria-hidden="true" />}
              <span>{item.title}</span>
            </button>
          )}
        </span>
      ))}
    </nav>
  );
}
