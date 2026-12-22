import { takeContractViolations } from './support/response-check';

// Every app built by createTestApp() records how its responses differ from
// api/openapi.yaml; a test that produced any such response fails here.
const failOnContractViolations = (): void => {
  const violations = takeContractViolations();
  if (violations.length > 0) {
    throw new Error(
      `Responses do not match api/openapi.yaml:\n${violations
        .map((violation) => `  - ${violation}`)
        .join('\n')}`,
    );
  }
};

afterEach(failOnContractViolations);
afterAll(failOnContractViolations);
