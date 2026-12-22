const attrs = typeof document === 'undefined' ? undefined : document.documentElement?.dataset;
export const localCatalog = Boolean(attrs?.studioRole);
export const templateListPath = localCatalog ? '/?templates=all' : '/featured';
export const studioSpace = attrs?.studioSpace;
export const studioRole = attrs?.studioRole;
export const privateKey = (name: string) => studioSpace ? name + '.' + studioSpace : name;
