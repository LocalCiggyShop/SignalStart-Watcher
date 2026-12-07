# Working efficiently

- Check the normal entry points, existing implementation, and relevant platform limits early. Make the smallest change that fully meets the request and preserves supported behavior, saved data, and safeguards.
- Reuse known build commands and batch independent reads and checks. Start with the most relevant verification and expand it when the change affects shared code, a check exposes a wider issue, or the project requires it.
- Keep runtime overhead low. Avoid unnecessary polling, repeated I/O, and duplicate work. Measure material performance changes before claiming an improvement.
- Reuse and extend existing tests and fixtures first. Add a test when existing coverage misses a meaningful regression or when the task requires one.
- Remove tests that cover intentionally retired behavior or duplicate coverage. Verify that the remaining tests still cover the supported behavior and relevant edge cases before removing them.
