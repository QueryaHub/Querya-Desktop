-- Format-SQL fixture (#2080): keywords, literals, quoted identifiers,
-- comments and dollar quotes in one script. Idempotency target.
select u.id, "Order Desc", `limit_col`
from users u
  join orders o on o.user_id = u.id
where u.status = 'not null'
   and u.name = 'it''s an order'
   and o.note like '%select%'
order by u.id desc
limit 10;

update orders
   set note = 'a backslash \' or not', total = total + 1
 where id in (select id from archive /* and not here */);

create function qa_body() returns void as $$
  begin update t set x = 1 where y = 'keep'; end
$$ language plpgsql;

do $fn$ begin null; end $fn$;

insert into log values ('C:\', e'E''cape''d', now());