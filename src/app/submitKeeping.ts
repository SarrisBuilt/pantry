import { startTransition, type FormEvent } from "react";

// React clears a form once its action finishes, even a refused one. Sending the
// data by hand keeps what was typed next to the error message.
export function submitKeeping(action: (data: FormData) => void) {
  return (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    startTransition(() => action(data));
  };
}
