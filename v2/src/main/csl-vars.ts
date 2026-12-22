// CSL 1.0.2 variables (plus a few common extensions). Used to strip
// non-bibliographic fields that metadata services add to CSL-JSON.
export const CSL_VARIABLES = new Set<string>([
  // standard variables
  'abstract', 'annote', 'archive', 'archive_collection', 'archive_location', 'archive-place', 'authority',
  'call-number', 'chapter-number', 'citation-label', 'citation-number', 'collection-title', 'collection-number',
  'container-title', 'container-title-short', 'dimensions', 'division', 'DOI', 'edition', 'event', 'event-title',
  'event-place', 'first-reference-note-number', 'genre', 'ISBN', 'ISSN', 'issue', 'jurisdiction', 'keyword',
  'language', 'locator', 'medium', 'note', 'number', 'number-of-pages', 'number-of-volumes',
  'original-publisher', 'original-publisher-place', 'original-title', 'page', 'page-first', 'part', 'part-title',
  'PMCID', 'PMID', 'printing', 'publisher', 'publisher-place', 'reviewed-genre', 'reviewed-title',
  'scale', 'section', 'source', 'status', 'supplement', 'title', 'title-short', 'URL', 'version', 'volume',
  'volume-title', 'year-suffix', 'shortTitle', 'journalAbbreviation', 'subtitle',
  // names
  'author', 'chair', 'collection-editor', 'compiler', 'composer', 'container-author', 'contributor', 'curator',
  'director', 'editor', 'editorial-director', 'executive-producer', 'guest', 'host', 'illustrator', 'interviewer',
  'narrator', 'organizer', 'original-author', 'performer', 'producer', 'recipient', 'reviewed-author',
  'script-writer', 'series-creator', 'translator',
  // dates
  'accessed', 'available-date', 'event-date', 'issued', 'original-date', 'submitted',
]);
