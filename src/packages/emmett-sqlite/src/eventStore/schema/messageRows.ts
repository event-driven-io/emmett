export const toCreatedColumn = (timestamp: Date): string =>
  timestamp.toISOString().replace('T', ' ').replace('Z', '');

export const fromCreatedColumn = (created: string): Date =>
  new Date(`${created.replace(' ', 'T')}Z`);
