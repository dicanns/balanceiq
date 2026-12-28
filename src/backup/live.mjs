// The cloud backup is built and tested on the computer, and its cloud side
// (supabase/functions/company-backup, migration 20261228000001) is not deployed
// yet. Until it is, and a real backup has been restored once, nothing in the app
// shows it or runs it. One switch, read by the screen and by the main process.
export const CLOUD_BACKUP_LIVE = false;
