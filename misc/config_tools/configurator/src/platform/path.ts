export type PathSeparator = '/' | '\\';

export function joinPath(...parts: string[]): string {
    const nonEmptyParts = parts.filter(part => part.length > 0);
    if (nonEmptyParts.length === 0) {
        return '';
    }

    return nonEmptyParts.slice(1).reduce((result, part) => {
        const separator = result.includes('\\') && !result.includes('/') ? '\\' : '/';
        const child = part.replace(/^[\\/]+/, '');
        if (result.endsWith('/') || result.endsWith('\\')) {
            return result + child;
        }
        return result + separator + child;
    }, nonEmptyParts[0]);
}

export function getPathSeparator(homeDir: string): PathSeparator {
    return homeDir.indexOf('\\') > 0 ? '\\' : '/';
}

export function expandHomePath(
    path: string,
    homeDir: string,
    separator: PathSeparator = getPathSeparator(homeDir),
): string {
    if (!path.startsWith('~')) {
        return path;
    }
    const rest = path.slice(1).replace(/^[\\/]+/, '');
    return rest.length > 0 ? homeDir + separator + rest : homeDir;
}

export function ensureTrailingSeparator(path: string, separator: PathSeparator): string {
    return path.charAt(path.length - 1) === separator ? path : path + separator;
}
