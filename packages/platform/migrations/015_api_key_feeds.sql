-- Allow an API key to be bound to multiple published data feeds.
alter table api_key add column if not exists feed_keys text[];

update api_key
   set feed_keys = array[feed_key]
 where feed_key is not null
   and feed_keys is null;
