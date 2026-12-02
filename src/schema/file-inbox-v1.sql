-- File activity derives solely from existing file/comment revisions, including tombstones.
CREATE OR REPLACE FUNCTION flightdeck_pg_refresh_file_view_attention() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE target UUID;
BEGIN
 IF TG_TABLE_NAME='flightdeck_pg_files' THEN target := NEW.id; ELSE target := NEW.file_id; END IF;
 UPDATE flightdeck_pg_resource_view_states SET activity_version=flightdeck_pg_file_activity_version(NEW.workspace_id,target)
 WHERE workspace_id=NEW.workspace_id AND resource_type='file' AND resource_id=target;
 RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS fd_refresh_file_view_attention ON flightdeck_pg_files;
CREATE TRIGGER fd_refresh_file_view_attention AFTER UPDATE ON flightdeck_pg_files FOR EACH ROW EXECUTE FUNCTION flightdeck_pg_refresh_file_view_attention();
DROP TRIGGER IF EXISTS fd_refresh_file_comment_view_attention ON flightdeck_pg_file_comments;
CREATE TRIGGER fd_refresh_file_comment_view_attention AFTER INSERT OR UPDATE ON flightdeck_pg_file_comments FOR EACH ROW EXECUTE FUNCTION flightdeck_pg_refresh_file_view_attention();
