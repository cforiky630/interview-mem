const MEBIBYTE = 1024 * 1024;

export const BACKUP_UPLOAD_LIMIT = 20 * MEBIBYTE;
export const BACKUP_JSON_LIMIT = 64 * MEBIBYTE;

export type BackupPreview = {
  exportedAt: string;
  decks: number;
  questions: number;
  reviews: number;
  followedAuthors: number;
};
