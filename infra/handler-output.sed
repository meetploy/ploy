# The output of the handler's container names no request of a project whose
# request logs are off. Run with -E on the output of workerd, which is one JSON
# object per line.

# What the handler tells its tail with each request: its id, project and
# deployment. The tail reads it from the trace, not from here.
/__ploy(RequestScope|UserWorkerAttempt|ServiceCall)/d

# Lines of the runtime itself have a "source". They repeat the url of a request
# or the text of an app's error without saying which project it was, so this
# goes for every project. Kept are the kind of a runtime error and its place in
# the runtime's code, or else the words up to the first other character.
/^\{"timestamp":"?[0-9]+"?,"level":"[a-z]+","source":"/!b
# Lines about the memory of a worker name only its deployment, the one about the
# process only sizes, and log metrics read them, so they stay whole.
/^\{"timestamp":"?[0-9]+"?,"level":"[a-z]+","source":"workerd\/server\/[^"]*","message":"(([a-z ]+ )?dynamic Workers?|Worker reached the heap limit;|process memory is high)( [a-z ]+)?; name(space)? = /b
s/^(\{"timestamp":"?[0-9]+"?,"level":"[a-z]+","source":"[^"]*","message":"([A-Za-z0-9 ,_-]+: |kj::getCaughtExceptionAsKj\(\) = )?[A-Za-z0-9_.+-]+(\/[A-Za-z0-9_.+-]+)*\.(c\+\+|h|capnp|rs):[0-9]+: (failed|overloaded|disconnected|unimplemented)(: ([a-z]+\.)*jsg\.[A-Za-z]+)?).*$/\1"}/
t
s/^(\{"timestamp":"?[0-9]+"?,"level":"[a-z]+","source":"[^"]*","message":"[A-Za-z0-9 ,_-]+)[;:"].*$/\1"}/
t
s/^(\{"timestamp":"?[0-9]+"?,"level":"[a-z]+","source":"[^"]*").*$/\1}/
