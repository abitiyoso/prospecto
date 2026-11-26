alter table public.research_runs
  drop constraint research_runs_results_check,
  add constraint research_runs_results_check check (
    case when jsonb_typeof(results) = 'array'
      then jsonb_array_length(results) <= case when kind = 'company' then 30 else 5 end
      else false
    end
  );
