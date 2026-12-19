/** DOMPurify's default link schemes plus `file:` and jdtls' `jdt:` (library classes). */
export const ALLOWED_URI = /^(?:(?:(?:f|ht)tps?|mailto|tel|file|jdt):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;
