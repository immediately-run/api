// sshKeygen.ts — a flips value signed with `ssh-keygen -Y sign -n ir-flips`, with a key that was made
// for this file and thrown away.
export const LINE = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGaycPXI8wOtpJbF6BKY2OpPRWanMc+kOUeZQsDO4iVp test only";
export const SIGNED = {
  document: "{\"env\":\"staging\",\"iss\":\"https://staging.immediately.run/_identity\",\"version\":7,\"routes\":{\"POST /lfs/batch\":\"local\"}}",
  signature: "-----BEGIN SSH SIGNATURE-----\nU1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAgZrJw9cjzA62klsXoEpjY6k9FZq\ncxz6Q5R5lCwM7iJWkAAAAIaXItZmxpcHMAAAAAAAAABnNoYTUxMgAAAFMAAAALc3NoLWVk\nMjU1MTkAAABA42l/TYcqYlgoDLfmuvHMyWGDp7R3wZG+F2MpMWMXvIF1lfDTgcTGIy+Ipi\nxZYrzJxFdQ3KKzMawuw4AqKpdHCw==\n-----END SSH SIGNATURE-----\n",
};
