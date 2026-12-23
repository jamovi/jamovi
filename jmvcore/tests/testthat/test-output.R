
context('output')

# an output with a column for each of vars, all of which the client has
# received. itemKeys, if given, are used in place of vars as the keys
createOutput <- function(vars=c('a', 'b', 'c'), itemKeys=NULL) {
    options <- Options$new()
    options$.addOption(OptionVariables$new('vars', vars))
    options$.addOption(OptionOutput$new('resids', list(
        value=TRUE,
        synced=vapply(`if`(is.null(itemKeys), vars, itemKeys), toJSON, '', USE.NAMES=FALSE))))
    output <- Output$new(
        options=options,
        name='resids',
        items='(vars)',
        clearWith='other')
    if ( ! is.null(itemKeys)) {
        n <- length(itemKeys)
        output$set(itemKeys, rep('', n), rep('', n), rep('continuous', n))
    }
    output
}

test_that('titles and descriptions can be set by key and by index', {

    metadata <- function(output) {
        outputs <- output$asProtoBuf()$outputs$outputs
        list(
            titles=vapply(outputs, function(x) x$title, ''),
            descriptions=vapply(outputs, function(x) x$description, ''))
    }

    initProtoBuf()
    output <- createOutput()
    output$set(
        keys=c('a', 'b', 'c'),
        titles=c('A', 'B', 'C'),
        descriptions=c('dA', 'dB', 'dC'),
        measureTypes=rep('continuous', 3))

    output$setTitle('B2', key='b')
    output$setDescription('dB2', key='b')
    expect_equal(metadata(output), list(
        titles=c('A', 'B2', 'C'), descriptions=c('dA', 'dB2', 'dC')))

    output$setTitle('C2', index=3)
    output$setDescription('dC2', index=3)
    expect_equal(metadata(output), list(
        titles=c('A', 'B2', 'C2'), descriptions=c('dA', 'dB2', 'dC2')))

    # the first, if neither is given
    output$setTitle('A2')
    output$setDescription('dA2')
    expected <- list(
        titles=c('A2', 'B2', 'C2'), descriptions=c('dA2', 'dB2', 'dC2'))
    expect_equal(metadata(output), expected)

    # keys which don't exist are ignored
    output$setTitle('X', key='x')
    output$setDescription('dX', key='x')
    expect_equal(metadata(output), expected)
})
