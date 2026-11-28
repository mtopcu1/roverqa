// Docker image references, parsed in one place (the supervisor pulls them; control builds update targets from them).

/** `repo:tag` → fromImage/tag for Docker's /images/create. Handles registry ports; a digest reference is kept whole. */
export function splitImage(image: string): { fromImage: string; tag: string } {
  if (image.includes('@')) return { fromImage: image, tag: '' };
  const slash = image.lastIndexOf('/');
  const colon = image.lastIndexOf(':');
  if (colon > slash) return { fromImage: image.slice(0, colon), tag: image.slice(colon + 1) };
  return { fromImage: image, tag: 'latest' };
}

/** Repository of an image reference, without tag or digest, lower case; Docker Hub's implicit prefixes removed. */
export function imageRepository(image: string): string {
  const repo = splitImage(image.split('@')[0]!).fromImage.toLowerCase();
  return repo.replace(/^(docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, '').replace(/^library\//, '');
}
